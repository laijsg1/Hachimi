import { isIP } from 'node:net'
import { OutboundError, outboundUrl } from '../security/outbound-http.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import { dateValue, bodyText, packet, sourceArgs, string, toolArg, validObjectId, withinSourceWindow } from './ambient-source-types.ts'
import type { AmbientRecord, ReadWindow } from './ambient-source-types.ts'
import { docsMime, gmailRecord, normalizeMime } from './ambient-sources.ts'
import { notionText } from './ambient-sources-extra.ts'
import { BrokerError } from './broker-http.ts'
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

const docCharLimit = 8192
const allowedDownloadMimes = new Set(['text/plain', 'text/markdown', 'text/x-markdown', docsMime])
const binaryContentType = /^(?:application\/(?:pdf|zip|gzip|x-gzip|x-tar|x-bzip2|x-xz|x-7z-compressed|vnd\.rar|x-rar-compressed|msword|vnd\.ms-|vnd\.openxmlformats-)|image\/|video\/|audio\/|font\/)/u

function truncateRun(run: string, max: number) {
  if (run.length <= max) return run
  let end = max
  if (end > 0 && run.charCodeAt(end - 1) >= 0xd800 && run.charCodeAt(end - 1) <= 0xdbff) end--
  return run.slice(0, end)
}

function collectDocumentContent(content: unknown, limit: number, depth = 0): string {
  if (!Array.isArray(content) || depth > 24 || limit <= 0) return ''
  let text = ''
  for (const item of content.slice(0, 4096)) {
    if (text.length >= limit) break
    const entry = packet(item)
    const run = string(packet(entry.textRun).content)
    if (run !== undefined) {
      text += truncateRun(run, limit - text.length)
      continue
    }
    const children = packet(entry.paragraph).elements
      ?? packet(entry.table).tableRows
      ?? entry.tableCells
      ?? packet(entry.tableOfContents).content
      ?? entry.content
    if (children !== undefined) {
      text += collectDocumentContent(children, limit - text.length, depth + 1)
    }
  }
  return text
}

function collectDocumentTabs(tabs: unknown, limit: number, depth = 0): string {
  if (!Array.isArray(tabs) || depth > 16 || limit <= 0) return ''
  let text = ''
  for (const raw of tabs.slice(0, 256)) {
    if (text.length >= limit) break
    const tab = packet(raw)
    const body = collectDocumentContent(packet(packet(tab.documentTab).body).content, limit - text.length)
    if (body) {
      const sep = text && !text.endsWith('\n') && !body.startsWith('\n') ? '\n' : ''
      text += sep + truncateRun(body, limit - text.length - sep.length)
    }
    if (text.length >= limit) break
    const child = collectDocumentTabs(tab.childTabs, limit - text.length, depth + 1)
    if (child) {
      const sep = text && !text.endsWith('\n') && !child.startsWith('\n') ? '\n' : ''
      text += sep + truncateRun(child, limit - text.length - sep.length)
    }
  }
  return text
}

function documentText(value: Record<string, unknown>): string {
  return Array.isArray(value.tabs)
    ? collectDocumentTabs(value.tabs, docCharLimit)
    : collectDocumentContent(packet(value.body).content, docCharLimit)
}

export function supportsRecord(tool: StoredTool, record: AmbientRecord) {
  if (tool.name === 'NOTION_FETCH_BLOCK_CONTENTS') return record.format === undefined || record.format === 'page'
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
      if (Buffer.byteLength(text) >= 4096) break
    }
    if (Buffer.byteLength(text) >= 4096) break
    const next = string(root.next_cursor)
    if (root.has_more !== true || !cursorArg || !next || next === cursor || !validObjectId(next)) break
    cursor = next
  }
  return text.trim() ? text : undefined
}

function detailArgs(tool: DetailTool, record: AmbientRecord) {
  const properties = tool.inputSchema.properties ?? {}
  if (tool.name === 'GOOGLEDRIVE_DOWNLOAD_FILE') {
    const mime = record.format === 'docs' || record.format === 'slides' ? 'text/plain' : undefined
    return sourceArgs(properties, [
      [['ro', 'read_only', 'readOnly'], true],
      [['mime_type', 'mimeType', 'export_mime_type', 'exportMimeType'], mime],
    ])
  }
  if (tool.name === 'GOOGLEDRIVE_GET_DOCUMENT') {
    const tabsArg = toolArg(properties, ['include_tabs_content', 'includeTabsContent'])
    return tabsArg ? { [tabsArg]: true } : {}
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

function allowedStorageHost(hostname: string) {
  const host = hostname.toLowerCase()
  return host === 'storage.googleapis.com'
    || host.endsWith('.composio.dev')
    || host.endsWith('.r2.cloudflarestorage.com')
    || /^(?:[a-z0-9-]+\.)?s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/iu.test(host)
}

export async function downloadDriveFile(raw: string, outbound: OutboundHttp, signal: AbortSignal, fence: () => void) {
  let url: URL
  try {
    url = outboundUrl(raw)
  } catch {
    throw new BrokerError(502, 'ambient_read_failed')
  }
  const hostname = url.hostname.replace(/^\[|\]$/gu, '')
  if (url.port || isIP(hostname) || !allowedStorageHost(hostname)) {
    throw new BrokerError(502, 'ambient_read_failed')
  }
  fence()
  let fenceError: unknown
  let response: Awaited<ReturnType<OutboundHttp>>
  try {
    response = await outbound(raw, {
      method: 'GET',
      signal,
      totalTimeoutMs: 15_000,
      maxResponseBytes: 1024 * 1024,
      beforeSend: () => {
        try { fence() }
        catch (error) { fenceError = error; throw error }
        return undefined
      },
    })
  } catch (error) {
    if (fenceError !== undefined) throw fenceError
    if (signal.aborted) throw signal.reason
    if (error instanceof OutboundError && error.code === 'outbound_response_limit') return
    throw new BrokerError(502, 'ambient_read_failed')
  }
  fence()
  if (response.status !== 200) throw new BrokerError(502, 'ambient_read_failed')
  const header = response.headers['content-type']
  const contentType = normalizeMime(Array.isArray(header) ? header[0] : header)
  if (contentType && binaryContentType.test(contentType)) return
  if (response.body.includes(0)) return
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(response.body)
  } catch {
    return
  }
}

export async function ambientDetail(record: AmbientRecord, tool: DetailTool, scope: string, window: ReadWindow, read: DetailRead,
  download?: (url: string) => Promise<string | undefined>,
) {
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
    const mime = normalizeMime(file.mimeType ?? file.mimetype ?? value.mimeType ?? value.mimetype)
    const allowedMime = mime === undefined || allowedDownloadMimes.has(mime)
      || (record.format === 'text' && mime === 'application/octet-stream')
    if (!allowedMime) return
    const modified = dateValue(value.modifiedTime ?? file.modifiedTime)
    if (value.trashed === true || Number.isFinite(modified) && (modified < window.after || modified >= window.until)) return
    const inline = string(value.downloaded_file_content) ?? string(file.content ?? file.text)
    if (inline !== undefined) return inline.includes('\0') ? undefined : inline
    const s3url = string(file.s3url)
    if (s3url && download) return download(s3url)
    return
  }
  if (tool.name === 'GOOGLEDRIVE_GET_DOCUMENT') {
    const modified = dateValue(value.modifiedTime)
    if (value.trashed === true || Number.isFinite(modified) && (modified < window.after || modified >= window.until)) return
    return documentText(value)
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
