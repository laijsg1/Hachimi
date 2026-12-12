import { readdir } from 'node:fs/promises'
import { extname, join } from 'node:path'
import {
  agentEmbedLinkTitle,
  extractAgentEmbeds,
  extractEmbedTitle,
  isHtmlMediaType,
  replaceStreamingAgentEmbeds,
} from '@hachimi/protocol'
import type { AttachmentV2, TurnV2, UploadedAttachment } from '@hachimi/protocol'
import type { openDatabase } from '../db/database.ts'
import { limitBytes } from '../db/context-text.ts'
import { attachmentFromRow } from '../db/attachments.ts'
import { readReport } from '../workspace/reports.ts'
import type { AttachmentStore } from './attachments.ts'
import { sanitizeHtmlEmbed } from './html-embed-sanitizer.ts'

const maxReportFiles = 8
const maxReportBytes = 32 * 1024 * 1024
const unavailableEmbedNotice = '[交互组件不可用]'
const sharedCwdExtensions = new Set(['.md', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.html'])
const inlineImageMediaTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml'])
const markdownLinkPattern = /(!*)\[([^\]\n]*)\]\(([^\s)]+)([ \t]+(?:"[^"\n]*"|'[^'\n]*'))?\)/gu

function isInlineImageMediaType(mediaType: string) {
  return inlineImageMediaTypes.has(mediaType.split(';', 1)[0]?.trim().toLowerCase() ?? '')
}

function attachmentV2Link(file: UploadedAttachment): AttachmentV2 {
  return {
    id: file.id,
    name: file.name,
    mediaType: file.mediaType,
    url: file.url,
    ...(file.width !== null && { width: file.width }),
    ...(file.height !== null && { height: file.height }),
  }
}

function plainMarkdownRanges(text: string): Array<{ start: number; end: number }> {
  const blocks: Array<{ start: number; end: number }> = []
  let activeFence: { char: string; len: number; start: number } | null = null
  let blockStart: number | null = null
  let pos = 0

  while (pos < text.length) {
    const nl = text.indexOf('\n', pos)
    const rawEnd = nl === -1 ? text.length : nl + 1
    const contentEnd = nl === -1 ? text.length : (text[nl - 1] === '\r' ? nl - 1 : nl)
    const line = text.slice(pos, contentEnd)

    if (activeFence) {
      const closeMatch = /^[ \t]{0,3}(`+|~+)[ \t]*$/u.exec(line)
      if (closeMatch && closeMatch[1]![0] === activeFence.char && closeMatch[1]!.length >= activeFence.len) {
        activeFence = null
      }
      pos = rawEnd
      continue
    }

    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})/u.exec(line)
    if (openMatch && !(openMatch[1]![0] === '`' && line.slice(openMatch[0].length).includes('`'))) {
      if (blockStart !== null) {
        blocks.push({ start: blockStart, end: pos })
        blockStart = null
      }
      activeFence = { char: openMatch[1]![0]!, len: openMatch[1]!.length, start: pos }
      pos = rawEnd
      continue
    }

    if (blockStart === null) blockStart = pos
    pos = rawEnd
  }

  if (activeFence !== null) blocks.push({ start: activeFence.start, end: text.length })
  else if (blockStart !== null) blocks.push({ start: blockStart, end: text.length })

  const ranges: Array<{ start: number; end: number }> = []
  for (const block of blocks) {
    let cursor = block.start
    while (cursor < block.end) {
      const tick = text.indexOf('`', cursor)
      if (tick === -1 || tick >= block.end) {
        ranges.push({ start: cursor, end: block.end })
        break
      }
      if (tick > cursor) ranges.push({ start: cursor, end: tick })
      let len = 1
      while (tick + len < block.end && text[tick + len] === '`') len += 1
      const needle = '`'.repeat(len)
      let searchFrom = tick + len
      let close = -1
      while (searchFrom < block.end) {
        const candidate = text.indexOf(needle, searchFrom)
        if (candidate === -1 || candidate + len > block.end) break
        const beforeIsTick = candidate > tick + len && text[candidate - 1] === '`'
        const afterIsTick = candidate + len < block.end && text[candidate + len] === '`'
        if (!beforeIsTick && !afterIsTick) {
          close = candidate
          break
        }
        searchFrom = candidate + 1
      }
      if (close === -1) break
      cursor = close + len
    }
  }
  return ranges
}

function reportPath(href: string) {
  let decoded: string
  if (/^file:\/\//iu.test(href)) {
    try {
      const parsed = new URL(href)
      if (parsed.protocol !== 'file:' || parsed.search || parsed.hash) return
      decoded = decodeURIComponent(parsed.pathname)
    } catch { return }
    if (decoded.split('/').includes('..') || decoded.includes('\\') || decoded.includes('\0')) return
    const marker = '/reports/'
    const idx = decoded.lastIndexOf(marker)
    if (idx === -1) return
    const rest = decoded.slice(idx + marker.length)
    return rest ? { path: rest, explicit: true } : undefined
  }
  if (/^sandbox:/iu.test(href)) {
    try { decoded = decodeURIComponent(href.slice('sandbox:'.length)) } catch { return }
    if (/[?#\\]/u.test(decoded) || decoded.includes('\0') || decoded.split('/').includes('..')) return
    const relative = decoded.replace(/^\/+/u, '')
    if (relative.startsWith('reports/')) {
      const rest = relative.slice('reports/'.length)
      return rest ? { path: rest, explicit: true } : undefined
    }
    const marker = '/reports/'
    const idx = decoded.lastIndexOf(marker)
    if (idx === -1) return
    const rest = decoded.slice(idx + marker.length)
    return rest ? { path: rest, explicit: true } : undefined
  }
  try { decoded = decodeURIComponent(href) } catch { return }
  const stripped = decoded.replace(/^(?:\.\/|\/)?reports\//u, '')
  return { path: stripped, explicit: stripped !== decoded }
}

type SealedEntry = {
  attachment: AttachmentV2
  embedTitle?: string
}

export async function sealWorkerReports(
  workspace: string,
  store: AttachmentStore,
  turn: TurnV2,
  text: string,
  reportScope = turn.id,
  scopedOnly = false,
  options?: {
    db?: ReturnType<typeof openDatabase>
    owner?: { sessionId: string; turnId: string; reportScope: string }
    reportScanText?: string
    redact?: (text: string) => string
  },
) {
  const attachments: AttachmentV2[] = []
  const extracts: string[] = []
  let sealedBytes = 0
  let probes = 0
  let omitted = 0
  let remaining = 16 * 1024
  const byName = new Map<string, SealedEntry>()
  const checked = new Map<string, SealedEntry | undefined>()

  async function considerTarget(encoded: string, htmlOnly: boolean) {
    if (!encoded) return
    if (checked.has(encoded)) return
    const candidate = reportPath(encoded)
    if (!candidate || (!candidate.explicit && /[/\\:#?]/u.test(candidate.path))) return
    const { explicit, path } = candidate
    const parts = path.split('/')
    const name = parts.at(-1)
    if (!name || (parts.length !== 1 && (!explicit || parts.length !== 2 || parts[0] !== reportScope))) {
      if (!htmlOnly) checked.set(encoded, undefined)
      return
    }
    if (htmlOnly && extname(name).toLowerCase() !== '.html') return
    checked.set(encoded, undefined)
    const sealed = byName.get(name)
    if (sealed) { checked.set(encoded, sealed); return }
    if (attachments.length >= maxReportFiles || sealedBytes >= maxReportBytes) { omitted++; return }
    if (++probes > 16) { omitted++; return }
    const owned = await readReport(workspace, name, reportScope)
    const report = owned ?? (!scopedOnly && explicit && parts.length === 1 ? await readReport(workspace, name) : undefined)
    if (!report) return
    let bytesToSeal = report.bytes
    let embedTitle: string | undefined
    if (isHtmlMediaType(report.mediaType)) {
      const sanitized = sanitizeHtmlEmbed(report.bytes.toString('utf8'), { redact: options?.redact })
      bytesToSeal = Buffer.from(sanitized.html, 'utf8')
      embedTitle = sanitized.title
    }
    if (sealedBytes + bytesToSeal.length > maxReportBytes) { omitted++; return }
    sealedBytes += bytesToSeal.length
    const attachment = attachmentV2Link(await store.seal(name, bytesToSeal, report.mediaType, options?.owner))
    const entry: SealedEntry = { attachment, ...(embedTitle !== undefined && { embedTitle }) }
    attachments.push(attachment)
    byName.set(name, entry)
    if (owned && remaining > 0 && ['.md', '.txt', '.json'].includes(extname(name).toLowerCase())) {
      const extract = limitBytes(name + '\n' + owned.bytes.toString('utf8', 0, remaining), remaining)
      extracts.push(extract)
      remaining -= Buffer.byteLength(extract) + 1
    }
    checked.set(encoded, entry)
  }

  async function scanSource(source: string) {
    for (const embed of extractAgentEmbeds(source)) {
      await considerTarget(embed.src, true)
    }
    for (const range of plainMarkdownRanges(source)) {
      const segment = source.slice(range.start, range.end)
      markdownLinkPattern.lastIndex = 0
      for (const match of segment.matchAll(markdownLinkPattern)) {
        const encoded = match[3]
        if (encoded) await considerTarget(encoded, false)
      }
    }
  }

  const scanText = options?.reportScanText ?? text
  await scanSource(scanText)
  if (options?.reportScanText !== undefined && options.reportScanText !== text) {
    await scanSource(text)
  }

  // 1. Replace complete <agent-embed ...> tags outside code blocks.
  const embeds = extractAgentEmbeds(text)
  let afterEmbeds = text
  if (embeds.length > 0) {
    let out = ''
    let cursor = 0
    for (const embed of embeds) {
      if (embed.start > cursor) out += text.slice(cursor, embed.start)
      const entry = checked.get(embed.src)
      if (entry && isHtmlMediaType(entry.attachment.mediaType)) {
        const safeTitle = extractEmbedTitle(entry.embedTitle ?? embed.title, entry.attachment.name)
        out += `[${safeTitle}](${entry.attachment.url} "${agentEmbedLinkTitle}")`
      } else {
        out += unavailableEmbedNotice
      }
      cursor = embed.end
    }
    if (cursor < text.length) out += text.slice(cursor)
    afterEmbeds = out
  }
  // 2. Sweep any remaining unclosed/malformed <agent-embed ...> tags outside code blocks.
  afterEmbeds = replaceStreamingAgentEmbeds(afterEmbeds, unavailableEmbedNotice)

  // 3. Rewrite markdown links and images outside code blocks.
  const ranges = plainMarkdownRanges(afterEmbeds)
  let rewritten = ''
  let cursor = 0
  for (const range of ranges) {
    if (range.start > cursor) rewritten += afterEmbeds.slice(cursor, range.start)
    const segment = afterEmbeds.slice(range.start, range.end)
    rewritten += segment.replace(
      markdownLinkPattern,
      (fullMatch, bangs: string, label: string, path: string, titlePart: string | undefined) => {
        const entry = checked.get(path)
        if (bangs.length > 0) {
          if (entry) {
            if (isInlineImageMediaType(entry.attachment.mediaType)) {
              return `![${label}](${entry.attachment.url})`
            }
            return `[${label || entry.attachment.name}](${entry.attachment.url})`
          }
          if (reportPath(path)?.explicit) return label
          if (/^https?:\/\//iu.test(path)) return `[${label || '图片'}](${path})`
          return label.trim() ? label : '图片'
        }
        if (entry) return `[${label}](${entry.attachment.url}${titlePart ?? ''})`
        if (reportPath(path)?.explicit) return label
        return fullMatch
      },
    )
    cursor = range.end
  }
  if (cursor < afterEmbeds.length) rewritten += afterEmbeds.slice(cursor)

  return { text: rewritten, attachments, omitted, reportExtract: extracts.join('\n') }
}

const partialFlights = new WeakMap<ReturnType<typeof openDatabase>, Map<string, Promise<AttachmentV2[]>>>()

export function sealPartialWorkerReports(
  db: ReturnType<typeof openDatabase>,
  workspace: string,
  store: AttachmentStore,
  turn: TurnV2,
  reportScope = turn.id,
  sharedCwd = false,
  redact?: (text: string) => string,
) {
  const flights = partialFlights.get(db) ?? new Map<string, Promise<AttachmentV2[]>>()
  partialFlights.set(db, flights)
  const previous = flights.get(turn.id)
  const sealing = Promise.resolve(previous).catch(() => undefined)
    .then(() => sealPartial(db, workspace, store, turn, reportScope, sharedCwd, redact))
    .finally(() => { if (flights.get(turn.id) === sealing) flights.delete(turn.id) })
  flights.set(turn.id, sealing)
  return sealing
}

async function sealPartial(
  db: ReturnType<typeof openDatabase>,
  workspace: string,
  store: AttachmentStore,
  turn: TurnV2,
  reportScope = turn.id,
  sharedCwd = false,
  redact?: (text: string) => string,
) {
  const entries = await readdir(join(workspace, 'reports', reportScope), { withFileTypes: true }).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  })
  const existing = db.prepare(`SELECT * FROM attachments WHERE origin='report' AND turn_id=? AND report_scope=?
    AND stored=1 ORDER BY rowid`).all(turn.id, reportScope).map(attachmentFromRow)
  const sealed = new Map(existing.map((file) => [file.name, file]))
  const totals = db.prepare(`SELECT count(*) AS count, coalesce(sum(byte_size),0) AS bytes FROM attachments
    WHERE origin='report' AND turn_id=? AND stored=1`).get(turn.id)!
  let count = Number(totals.count)
  let sealedBytes = Number(totals.bytes)
  const names = entries.filter((entry) => entry.isFile() && (!sharedCwd || sharedCwdExtensions.has(extname(entry.name).toLowerCase())))
    .map(({ name }) => name).sort()
  let omitted = 0
  for (const name of names) {
    if (sealed.has(name)) continue
    if (count >= maxReportFiles || sealedBytes >= maxReportBytes) { omitted++; continue }
    const report = await readReport(workspace, name, reportScope)
    if (!report) continue
    let bytesToSeal = report.bytes
    if (isHtmlMediaType(report.mediaType)) {
      const sanitized = sanitizeHtmlEmbed(report.bytes.toString('utf8'), { redact })
      bytesToSeal = Buffer.from(sanitized.html, 'utf8')
    }
    if (sealedBytes + bytesToSeal.length > maxReportBytes) { omitted++; continue }
    const saved = await store.seal(name, bytesToSeal, report.mediaType, { sessionId: turn.sessionId, turnId: turn.id, reportScope })
    sealed.set(name, saved)
    count++
    sealedBytes += saved.byteSize
  }
  if (omitted) process.stderr.write(`部分报告超限，已略过 ${omitted} 个文件\n`)
  return [...sealed.values()].map(attachmentV2Link)
}
