import { isIP } from 'node:net'
import { inflateRawSync } from 'node:zlib'
import sax from 'sax'
import { OutboundError, outboundUrl } from '../security/outbound-http.ts'
import type { OutboundHttp } from '../security/outbound-http.ts'
import { dateValue, bodyText, packet, sourceArgs, string, toolArg, validObjectId, withinSourceWindow } from './ambient-source-types.ts'
import type { AmbientRecord, ReadWindow } from './ambient-source-types.ts'
import { docsMime, docxMime, driveV4Scope, gmailRecord, normalizeMime, pptxMime, sheetsMime, xlsxMime } from './ambient-sources.ts'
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
const ooxmlFormats = new Set(['docx', 'pptx', 'xlsx'])
const driveV4OnlyFormats = new Set(['sheets', 'docx', 'pptx', 'xlsx'])
const allowedDownloadMimes = new Set([
  'text/plain', 'text/markdown', 'text/x-markdown', 'text/csv', docsMime, sheetsMime, docxMime, pptxMime, xlsxMime, 'application/zip',
])
const binaryContentType = /^(?:application\/(?:pdf|zip|gzip|x-gzip|x-tar|x-bzip2|x-xz|x-7z-compressed|vnd\.rar|x-rar-compressed|msword|vnd\.ms-|vnd\.openxmlformats-)|image\/|video\/|audio\/|font\/)/u
const ooxmlMaxDownloadBytes = 1024 * 1024
const ooxmlMaxEntryBytes = 512 * 1024
const ooxmlMaxTotalDecompressedBytes = 1024 * 1024
const ooxmlMaxExtractedEntries = 32
const ooxmlMaxCentralEntries = 512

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

export function supportsRecord(tool: StoredTool, record: AmbientRecord, scope?: string) {
  if (tool.name === 'NOTION_FETCH_BLOCK_CONTENTS') return record.format === undefined || record.format === 'page'
  if (tool.name === 'GOOGLEDRIVE_GET_DOCUMENT') return record.format === 'docs'
  if (tool.name === 'GOOGLEDRIVE_DOWNLOAD_FILE') {
    if (record.format && driveV4OnlyFormats.has(record.format) && scope !== undefined && scope !== driveV4Scope) return false
    if (record.format === 'text' || (record.format && ooxmlFormats.has(record.format))) return true
    if (record.format !== 'docs' && record.format !== 'slides' && record.format !== 'sheets') return false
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
      if (Buffer.byteLength(text) >= 12_288) break
    }
    if (Buffer.byteLength(text) >= 12_288) break
    const next = string(root.next_cursor)
    if (root.has_more !== true || !cursorArg || !next || next === cursor || !validObjectId(next)) break
    cursor = next
  }
  return text.trim() ? text : undefined
}

function detailArgs(tool: DetailTool, record: AmbientRecord) {
  const properties = tool.inputSchema.properties ?? {}
  if (tool.name === 'GOOGLEDRIVE_DOWNLOAD_FILE') {
    const mime = record.format === 'sheets' ? 'text/csv'
      : record.format === 'docs' || record.format === 'slides' ? 'text/plain' : undefined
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

async function fetchDriveStorageResponse(raw: string, outbound: OutboundHttp, signal: AbortSignal, fence: () => void) {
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
      maxResponseBytes: ooxmlMaxDownloadBytes,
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
  return response
}

export async function downloadDriveFile(raw: string, outbound: OutboundHttp, signal: AbortSignal, fence: () => void) {
  const response = await fetchDriveStorageResponse(raw, outbound, signal, fence)
  if (!response) return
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

export async function downloadDriveBytes(raw: string, outbound: OutboundHttp, signal: AbortSignal, fence: () => void) {
  const response = await fetchDriveStorageResponse(raw, outbound, signal, fence)
  return response?.body
}

function wantedOoxmlEntry(name: string, format: 'docx' | 'pptx' | 'xlsx') {
  if (!name || name.includes('..') || name.startsWith('/') || /\.(?:rels|bin|vba)$/iu.test(name)) return false
  if (format === 'docx') return name === 'word/document.xml' || /^word\/(?:header|footer)\d*\.xml$/u.test(name)
  if (format === 'pptx') return /^ppt\/slides\/slide\d+\.xml$/u.test(name)
  return name === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/u.test(name)
}

function numericSuffix(name: string) {
  const match = /(\d+)\.xml$/u.exec(name)
  return match ? Number(match[1]) : 0
}

function unzipBoundedOoxml(zip: Buffer, format: 'docx' | 'pptx' | 'xlsx'): Map<string, string> | undefined {
  if (zip.length < 22 || zip.length > ooxmlMaxDownloadBytes) return
  let eocdOffset = -1
  const minOffset = Math.max(0, zip.length - 65557)
  for (let offset = zip.length - 22; offset >= minOffset; offset--) {
    if (zip.readUInt32LE(offset) === 0x06054b50) {
      eocdOffset = offset
      break
    }
  }
  if (eocdOffset < 0) return
  const totalEntries = zip.readUInt16LE(eocdOffset + 10)
  const centralSize = zip.readUInt32LE(eocdOffset + 12)
  const centralOffset = zip.readUInt32LE(eocdOffset + 16)
  if (totalEntries > ooxmlMaxCentralEntries || centralOffset + centralSize > eocdOffset) return

  type Entry = { name: string; method: number; compressedSize: number; uncompressedSize: number; localOffset: number }
  const entries: Entry[] = []
  let cursor = centralOffset
  for (let i = 0; i < totalEntries && cursor + 46 <= centralOffset + centralSize; i++) {
    if (zip.readUInt32LE(cursor) !== 0x02014b50) return
    const flags = zip.readUInt16LE(cursor + 8)
    const method = zip.readUInt16LE(cursor + 10)
    const compressedSize = zip.readUInt32LE(cursor + 20)
    const uncompressedSize = zip.readUInt32LE(cursor + 24)
    const nameLen = zip.readUInt16LE(cursor + 28)
    const extraLen = zip.readUInt16LE(cursor + 30)
    const commentLen = zip.readUInt16LE(cursor + 32)
    const localOffset = zip.readUInt32LE(cursor + 42)
    const nameEnd = cursor + 46 + nameLen
    if (nameEnd + extraLen + commentLen > centralOffset + centralSize) return
    const name = zip.subarray(cursor + 46, nameEnd).toString('utf8')
    cursor = nameEnd + extraLen + commentLen
    if ((flags & 0x01) !== 0) continue // encrypted
    if (!wantedOoxmlEntry(name, format)) continue
    if (method !== 0 && method !== 8) continue
    if (uncompressedSize > ooxmlMaxEntryBytes || compressedSize > ooxmlMaxDownloadBytes) continue
    entries.push({ name, method, compressedSize, uncompressedSize, localOffset })
  }
  entries.sort((a, b) => {
    if (a.name === 'word/document.xml' || a.name === 'xl/sharedStrings.xml') return -1
    if (b.name === 'word/document.xml' || b.name === 'xl/sharedStrings.xml') return 1
    return numericSuffix(a.name) - numericSuffix(b.name) || a.name.localeCompare(b.name)
  })

  const xmlFiles = new Map<string, string>()
  let totalDecompressed = 0
  let extracted = 0
  for (const entry of entries) {
    if (extracted >= ooxmlMaxExtractedEntries) break
    if (entry.localOffset + 30 > zip.length || zip.readUInt32LE(entry.localOffset) !== 0x04034b50) continue
    const localNameLen = zip.readUInt16LE(entry.localOffset + 26)
    const localExtraLen = zip.readUInt16LE(entry.localOffset + 28)
    const dataStart = entry.localOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + entry.compressedSize
    if (dataEnd > zip.length) continue
    const payload = zip.subarray(dataStart, dataEnd)
    let raw: Buffer
    try {
      raw = entry.method === 0 ? payload : inflateRawSync(payload, { maxOutputLength: ooxmlMaxEntryBytes })
    } catch {
      continue
    }
    if (raw.length > ooxmlMaxEntryBytes) continue
    totalDecompressed += raw.length
    if (totalDecompressed > ooxmlMaxTotalDecompressedBytes) break
    const xml = raw.toString('utf8')
    if (/<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(xml)) throw new Error('ooxml_unsafe_dtd')
    xmlFiles.set(entry.name, xml)
    extracted++
  }
  return xmlFiles
}

function parseXmlStrict(xml: string, handlers: {
  onOpen?: (name: string, attrs: Record<string, string>) => void
  onClose?: (name: string) => void
  onText?: (value: string) => void
}) {
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/iu.test(xml)) throw new Error('ooxml_unsafe_dtd')
  const parser = sax.parser(true, { trim: false, normalize: false })
  parser.ondoctype = () => { throw new Error('ooxml_unsafe_dtd') }
  parser.onopentag = (node) => handlers.onOpen?.(node.name, node.attributes as Record<string, string>)
  parser.onclosetag = (name) => handlers.onClose?.(name)
  parser.ontext = (value) => handlers.onText?.(value)
  parser.write(xml).close()
}

export function extractOoxmlText(zip: Buffer, format: 'docx' | 'pptx' | 'xlsx'): string | undefined {
  let files: Map<string, string> | undefined
  try {
    files = unzipBoundedOoxml(zip, format)
  } catch {
    return undefined
  }
  if (!files || files.size === 0) return undefined
  const chunks: string[] = []
  let totalChars = 0
  const push = (text: string) => {
    if (!text || totalChars >= docCharLimit) return
    const next = truncateRun(text, docCharLimit - totalChars)
    chunks.push(next)
    totalChars += next.length
  }

  try {
    if (format === 'docx') {
      for (const xml of files.values()) {
        if (totalChars >= docCharLimit) break
        let inText = false
        parseXmlStrict(xml, {
          onOpen: (name) => {
            if (name === 'w:t' || name === 'w:delText') inText = true
            else if (name === 'w:tab') push('\t')
            else if (name === 'w:br') push('\n')
          },
          onClose: (name) => {
            if (name === 'w:t' || name === 'w:delText') inText = false
            else if (name === 'w:p' || name === 'w:tr') push('\n')
          },
          onText: (value) => { if (inText) push(value) },
        })
      }
    } else if (format === 'pptx') {
      for (const xml of files.values()) {
        if (totalChars >= docCharLimit) break
        let inText = false
        parseXmlStrict(xml, {
          onOpen: (name) => {
            if (name === 'a:t') inText = true
          },
          onClose: (name) => {
            if (name === 'a:t') inText = false
            else if (name === 'a:p') push('\n')
          },
          onText: (value) => { if (inText) push(value) },
        })
        push('\n')
      }
    } else {
      const sharedStrings: string[] = []
      const sstXml = files.get('xl/sharedStrings.xml')
      if (sstXml) {
        let inSi = false
        let inT = false
        let current = ''
        parseXmlStrict(sstXml, {
          onOpen: (name) => {
            if (name === 'si') { inSi = true; current = '' }
            else if (inSi && name === 't') inT = true
          },
          onClose: (name) => {
            if (name === 't') inT = false
            else if (name === 'si') { sharedStrings.push(current); inSi = false }
          },
          onText: (value) => { if (inSi && inT) current += value },
        })
      }
      for (const [name, xml] of files) {
        if (name === 'xl/sharedStrings.xml') continue
        if (totalChars >= docCharLimit) break
        let cellType = ''
        let inVal = false
        let inInlineT = false
        let cellVal = ''
        let rowCells: string[] = []
        parseXmlStrict(xml, {
          onOpen: (tag, attrs) => {
            if (tag === 'row') rowCells = []
            else if (tag === 'c') { cellType = attrs.t ?? ''; cellVal = '' }
            else if (tag === 'v') inVal = true
            else if (tag === 't' && cellType === 'inlineStr') inInlineT = true
          },
          onClose: (tag) => {
            if (tag === 'v') inVal = false
            else if (tag === 't') inInlineT = false
            else if (tag === 'c') {
              if (cellType === 's') {
                const idx = Number(cellVal)
                rowCells.push(Number.isInteger(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx]! : '')
              } else {
                rowCells.push(cellVal)
              }
            } else if (tag === 'row') {
              const line = rowCells.filter(Boolean).join('\t')
              if (line) push(line + '\n')
            }
          },
          onText: (value) => {
            if (inVal || inInlineT) cellVal += value
          },
        })
      }
    }
  } catch {
    return undefined
  }
  const out = chunks.join('').trim()
  return out || undefined
}

function decodeInlineOoxml(value: Record<string, unknown>, file: Record<string, unknown>): Buffer | undefined {
  const b64 = string(file.base64) ?? (file.encoding === 'base64' ? string(file.content ?? file.text ?? value.downloaded_file_content) : undefined)
  if (b64 !== undefined) {
    if (!/^[A-Za-z0-9+/=\r\n]+$/u.test(b64) || b64.length > ooxmlMaxDownloadBytes * 1.4) return
    return Buffer.from(b64, 'base64')
  }
  const inline = string(value.downloaded_file_content) ?? string(file.content ?? file.text)
  if (inline === undefined) return
  if (inline.startsWith('UEsDB')) {
    if (!/^[A-Za-z0-9+/=\r\n]+$/u.test(inline) || inline.length > ooxmlMaxDownloadBytes * 1.4) return
    return Buffer.from(inline, 'base64')
  }
  return undefined
}

export async function ambientDetail(record: AmbientRecord, tool: DetailTool, scope: string, window: ReadWindow, read: DetailRead,
  download?: (url: string) => Promise<string | undefined>,
  downloadBytes?: (url: string) => Promise<Buffer | undefined>,
) {
  if (tool.name === 'GOOGLEDRIVE_DOWNLOAD_FILE' && record.format && driveV4OnlyFormats.has(record.format) && scope !== driveV4Scope) return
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
    if (record.format && driveV4OnlyFormats.has(record.format) && scope !== driveV4Scope) return
    const file = packet(value.downloaded_file_content)
    const mime = normalizeMime(file.mimeType ?? file.mimetype ?? value.mimeType ?? value.mimetype)
    const allowedMime = mime === undefined || allowedDownloadMimes.has(mime)
      || ((record.format === 'text' || (record.format && ooxmlFormats.has(record.format))) && mime === 'application/octet-stream')
    if (!allowedMime) return
    const modified = dateValue(value.modifiedTime ?? file.modifiedTime)
    if (value.trashed === true || Number.isFinite(modified) && (modified < window.after || modified >= window.until)) return
    if (record.format && ooxmlFormats.has(record.format)) {
      const format = record.format as 'docx' | 'pptx' | 'xlsx'
      const inlineZip = decodeInlineOoxml(value, file)
      if (inlineZip) return extractOoxmlText(inlineZip, format)
      const s3url = string(file.s3url)
      if (s3url && downloadBytes) {
        const bytes = await downloadBytes(s3url)
        if (bytes) return extractOoxmlText(bytes, format)
      }
      return
    }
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
