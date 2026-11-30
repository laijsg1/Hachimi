import { dateValue, bodyText, packet, sourceArgs, string, toolArg, validObjectId, withinSourceWindow } from './ambient-source-types.ts'
import type { AmbientRecord, ReadWindow } from './ambient-source-types.ts'
import { docsMime, gmailRecord } from './ambient-sources.ts'
import { notionText } from './ambient-sources-extra.ts'
import type { StoredTool } from './connector-tools.ts'

const identifiers: Record<string, readonly string[]> = {
  GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID: ['message_id', 'messageId', 'id'],
  GOOGLEDRIVE_DOWNLOAD_FILE: ['file_id', 'fileId', 'id'],
  GOOGLEDRIVE_GET_DOCUMENT: ['document_id', 'documentId', 'id'],
  NOTION_FETCH_BLOCK_CONTENTS: ['block_id', 'blockId', 'id'],
  OUTLOOK_OUTLOOK_GET_MESSAGE: ['message_id', 'messageId', 'id'],
  OUTLOOK_GET_MAIL_FOLDER_MESSAGE: ['message_id', 'messageId', 'id'],
  OUTLOOK_GET_MESSAGE: ['message_id', 'messageId', 'id'],
  OUTLOOK_GET_USER_CHILD_FOLDER_MESSAGE: ['message_id', 'messageId', 'id'],
  CONFLUENCE_GET_PAGE_BY_ID: ['page_id', 'pageId', 'id'],
  LINEAR_GET_LINEAR_ISSUE: ['id', 'issue_id', 'issueId'],
}

export function detailIdArg(tool: StoredTool) {
  return toolArg(tool.inputSchema.properties ?? {}, identifiers[tool.name] ?? [])
}

function documentText(content: unknown, depth = 0): string {
  if (!Array.isArray(content) || depth > 8) return ''
  let text = ''
  for (const item of content.slice(0, 4096)) {
    const entry = packet(item)
    const run = string(packet(entry.textRun).content)
    const children = packet(entry.paragraph).elements ?? packet(entry.table).tableRows ?? entry.tableCells ?? entry.content
    text += run ?? documentText(children, depth + 1)
    if (text.length >= 4096) return text
  }
  return text
}

export function supportsRecord(tool: StoredTool, record: AmbientRecord) {
  if (tool.name === 'GOOGLEDRIVE_GET_DOCUMENT') return record.format === 'docs'
  if (tool.name === 'GOOGLEDRIVE_DOWNLOAD_FILE') {
    if (record.format === 'text') return true
    if (record.format !== 'docs' && record.format !== 'slides') return false
    return Boolean(toolArg(tool.inputSchema.properties ?? {}, ['mime_type', 'mimeType', 'export_mime_type', 'exportMimeType']))
  }
  return true
}

type DetailTool = StoredTool & { version: string }
type DetailRead = (tool: DetailTool, args: object) => Promise<unknown>

async function notionBody(record: AmbientRecord, tool: DetailTool, idArg: string, read: DetailRead) {
  const properties = tool.inputSchema.properties ?? {}
  const cursorArg = toolArg(properties, ['start_cursor', 'startCursor'])
  let cursor: string | undefined
  let text = ''
  for (let page = 0; page < 2; page++) {
    const root = packet(await read(tool, { [idArg]: record.id, ...sourceArgs(properties, [
      [['page_size', 'pageSize'], 25], [['start_cursor', 'startCursor'], cursor],
    ]) }))
    if (root.block_id && root.block_id !== record.id) return
    if (!Array.isArray(root.results)) return
    for (const raw of root.results.slice(0, 100)) {
      const block = packet(raw)
      if (block.archived === true || block.in_trash === true || !validObjectId(string(block.id) ?? '')) continue
      const parent = packet(block.parent)
      const parentId = parent.block_id ?? parent.page_id
      if (parentId && parentId !== record.id) continue
      text += notionText(packet(block[string(block.type) ?? '']).rich_text) + '\n'
      if (Buffer.byteLength(text) >= 4096) return text
    }
    const next = string(root.next_cursor)
    if (root.has_more !== true || !cursorArg || !next || next === cursor || !validObjectId(next)) break
    cursor = next
  }
  return text
}

function detailArgs(tool: DetailTool, record: AmbientRecord) {
  const properties = tool.inputSchema.properties ?? {}
  const mime = record.format === 'docs' ? 'text/plain' : record.format === 'slides' ? 'text/markdown' : undefined
  if (tool.name === 'GOOGLEDRIVE_DOWNLOAD_FILE') {
    return sourceArgs(properties, [
      [['ro', 'read_only', 'readOnly'], true],
      [['mime_type', 'mimeType', 'export_mime_type', 'exportMimeType'], mime],
    ])
  }
  if (tool.name === 'CONFLUENCE_GET_PAGE_BY_ID') return sourceArgs(properties, [[['body_format', 'bodyFormat'], 'storage']])
  if (tool.name.startsWith('OUTLOOK_')) {
    return sourceArgs(properties, [[['folder_id', 'mail_folder_id', 'folder', 'folderId'], record.context]])
  }
  if (tool.name === 'GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID') {
    return sourceArgs(properties, [[['user_id', 'userId'], 'me'], [['format'], 'full']])
  }
  return {}
}

export async function ambientDetail(record: AmbientRecord, tool: DetailTool, scope: string, window: ReadWindow, read: DetailRead) {
  const idArg = detailIdArg(tool)
  if (!idArg) return
  if (tool.name === 'NOTION_FETCH_BLOCK_CONTENTS') return notionBody(record, tool, idArg, read)
  const root = packet(await read(tool, { [idArg]: record.id, ...detailArgs(tool, record) }))
  const value = packet(root.message ?? root.document ?? root.issue ?? root.page ?? root)
  const id = string(value.messageId ?? value.documentId ?? value.file_id ?? value.id)
  if (id && id !== record.id) return
  if (tool.name.startsWith('GMAIL_')) {
    const [checked] = gmailRecord(value, scope)
    if (!checked || checked.id !== record.id || !withinSourceWindow(checked, window)) return
    return checked.bodyText ?? checked.snippet
  }
  if (tool.name === 'GOOGLEDRIVE_DOWNLOAD_FILE') {
    const file = packet(value.downloaded_file_content)
    if (file.mimeType && !['text/plain', 'text/markdown', docsMime].includes(String(file.mimeType))) return
    const modified = dateValue(value.modifiedTime ?? file.modifiedTime)
    if (value.trashed === true || Number.isFinite(modified) && (modified < window.after || modified >= window.until)) return
    return string(value.downloaded_file_content) ?? string(file.content ?? file.text)
  }
  if (tool.name === 'GOOGLEDRIVE_GET_DOCUMENT') {
    const modified = dateValue(value.modifiedTime)
    if (value.trashed === true || Number.isFinite(modified) && (modified < window.after || modified >= window.until)) return
    return documentText(packet(value.body).content)
  }
  if (tool.name.startsWith('OUTLOOK_')) {
    const folder = string(value.folder ?? value.folderName ?? value.parentFolderId)?.toLowerCase()
    const time = dateValue(value.lastModifiedDateTime ?? value.receivedDateTime)
    if (id !== record.id || folder === 'deleteditems' || (folder === 'inbox' || folder === 'sentitems') && folder !== record.context || Number.isFinite(time) && (time < window.after || time >= window.until)) return
    return bodyText(packet(value.body).content)
  }
  if (tool.name === 'LINEAR_GET_LINEAR_ISSUE' && id === record.id) {
    const time = dateValue(value.updatedAt)
    if (Number.isFinite(time) && time >= window.after && time < window.until) return bodyText(value.description)
  }
  if (tool.name === 'CONFLUENCE_GET_PAGE_BY_ID' && id === record.id && value.status === 'current') {
    const time = dateValue(packet(value.version).createdAt)
    if (Number.isFinite(time) && time >= window.after && time < window.until) return bodyText(packet(packet(value.body).storage).value)
  }
}
