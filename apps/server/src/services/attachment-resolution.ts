import {
  agentEmbedLinkTitle,
  extractAgentEmbeds,
  extractEmbedTitle,
  isHtmlMediaType,
  replaceStreamingAgentEmbeds,
} from '@hachimi/protocol'
import type { AttachmentV2, UploadedAttachment } from '@hachimi/protocol'
import { getAttachment } from '../db/attachments.ts'
import type { openDatabase } from '../db/database.ts'

const unavailableEmbedNotice = '[交互组件不可用]'
const inlineImageMediaTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml'])
const markdownLinkPattern = /(!*)\[([^\]\n]*)\]\(([^\s)]+)([ \t]+(?:"[^"\n]*"|'[^'\n]*'))?\)/gu
const openAgentEmbedPattern = /<agent-embed(?=\s)([^>]*?)>/giu
const srcAttrPattern = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/iu
const titleAttrPattern = /\btitle\s*=\s*(?:"([^"]*)"|'([^']*)')/iu

function isInlineImageMediaType(mediaType: string) {
  return inlineImageMediaTypes.has(mediaType.split(';', 1)[0]?.trim().toLowerCase() ?? '')
}

function attachmentV2From(file: UploadedAttachment): AttachmentV2 {
  return {
    id: file.id,
    name: file.name,
    mediaType: file.mediaType,
    url: file.url,
    ...(file.width !== null && { width: file.width }),
    ...(file.height !== null && { height: file.height }),
  }
}

function parseAttachmentRef(href: string): string | undefined {
  const match = /^attachment:([^\s"'<>)]+)$/iu.exec(href.trim())
  if (!match?.[1]) return undefined
  try {
    return decodeURIComponent(match[1])
  } catch {
    return match[1]
  }
}

function parseApiAttachmentId(href: string): string | undefined {
  const match = /^\/api\/attachments\/([^/?#]+)$/u.exec(href.trim())
  if (!match?.[1]) return undefined
  try {
    return decodeURIComponent(match[1])
  } catch {
    return match[1]
  }
}

function plainMarkdownRanges(text: string): Array<{ start: number; end: number }> {
  const blocks: Array<{ start: number; end: number }> = []
  let activeFence: { char: string; len: number } | null = null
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
      activeFence = { char: openMatch[1]![0]!, len: openMatch[1]!.length }
      pos = rawEnd
      continue
    }

    if (blockStart === null) blockStart = pos
    pos = rawEnd
  }

  if (blockStart !== null) blocks.push({ start: blockStart, end: text.length })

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

function addMessageAttachmentsFromJson(allowed: Set<string>, raw: unknown) {
  if (typeof raw !== 'string' || raw === '[]') return
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return
    for (const item of parsed) {
      if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
        allowed.add((item as { id: string }).id)
      }
    }
  } catch {
    // Ignore malformed JSON.
  }
}

export function collectAllowedAttachmentIds(
  db: ReturnType<typeof openDatabase>,
  input: { sessionId: string; watermarkSeq?: number; allowedThreadIds?: ReadonlySet<string> },
): Set<string> {
  const allowed = new Set<string>()
  const sessionAttachmentRows = input.watermarkSeq !== undefined
    ? db.prepare(`
        SELECT a.id FROM attachments a
        JOIN messages m ON m.id = a.message_id
        WHERE m.session_id = ? AND m.seq <= ? AND a.stored = 1
      `).all(input.sessionId, input.watermarkSeq)
    : db.prepare(`
        SELECT a.id FROM attachments a
        JOIN messages m ON m.id = a.message_id
        WHERE m.session_id = ? AND a.stored = 1
      `).all(input.sessionId)
  for (const row of sessionAttachmentRows) {
    if (typeof row.id === 'string') allowed.add(row.id)
  }

  const sessionMessageRows = input.watermarkSeq !== undefined
    ? db.prepare(`
        SELECT attachments FROM messages
        WHERE session_id = ? AND seq <= ? AND attachments <> '[]'
      `).all(input.sessionId, input.watermarkSeq)
    : db.prepare(`
        SELECT attachments FROM messages
        WHERE session_id = ? AND attachments <> '[]'
      `).all(input.sessionId)
  for (const row of sessionMessageRows) {
    addMessageAttachmentsFromJson(allowed, row.attachments)
  }

  if (input.allowedThreadIds && input.allowedThreadIds.size > 0) {
    const threadIdsJson = JSON.stringify([...input.allowedThreadIds])
    const threadAttachmentRows = db.prepare(`
      SELECT a.id FROM attachments a
      JOIN messages m ON m.id = a.message_id
      WHERE m.session_id IN (SELECT value FROM json_each(?)) AND a.stored = 1
    `).all(threadIdsJson)
    for (const row of threadAttachmentRows) {
      if (typeof row.id === 'string') allowed.add(row.id)
    }

    const threadMessageRows = db.prepare(`
      SELECT attachments FROM messages
      WHERE session_id IN (SELECT value FROM json_each(?)) AND attachments <> '[]'
    `).all(threadIdsJson)
    for (const row of threadMessageRows) {
      addMessageAttachmentsFromJson(allowed, row.attachments)
    }
  }

  return allowed
}

export function resolveAllowedAttachments(
  db: ReturnType<typeof openDatabase>,
  text: string,
  allowedIds: ReadonlySet<string>,
  existing?: readonly AttachmentV2[],
): { text: string; attachments: AttachmentV2[] } {
  const attachments: AttachmentV2[] = existing ? [...existing] : []
  const byId = new Map<string, AttachmentV2>(attachments.map((item) => [item.id, item]))
  const fileCache = new Map<string, UploadedAttachment | undefined>()

  function lookupAllowed(id: string): UploadedAttachment | undefined {
    if (!allowedIds.has(id)) return undefined
    if (fileCache.has(id)) return fileCache.get(id)
    const file = getAttachment(db, id)?.file
    fileCache.set(id, file)
    return file
  }

  function appendAllowed(file: UploadedAttachment): AttachmentV2 {
    const existingItem = byId.get(file.id)
    if (existingItem) return existingItem
    const item = attachmentV2From(file)
    byId.set(item.id, item)
    attachments.push(item)
    return item
  }

  function resolveEmbed(src: string, rawTitle?: string): string {
    const id = parseAttachmentRef(src)
    if (id) {
      const file = lookupAllowed(id)
      if (file && isHtmlMediaType(file.mediaType)) {
        const item = appendAllowed(file)
        const safeTitle = extractEmbedTitle(rawTitle, item.name)
        return `[${safeTitle}](${item.url} "${agentEmbedLinkTitle}")`
      }
    }
    return unavailableEmbedNotice
  }

  // 1. Resolve complete <agent-embed ...> tags outside code blocks.
  const embeds = extractAgentEmbeds(text)
  let afterEmbeds = text
  if (embeds.length > 0) {
    let out = ''
    let cursor = 0
    for (const embed of embeds) {
      if (embed.start > cursor) out += text.slice(cursor, embed.start)
      out += resolveEmbed(embed.src, embed.title)
      cursor = embed.end
    }
    if (cursor < text.length) out += text.slice(cursor)
    afterEmbeds = out
  }

  // 2. Resolve any unclosed <agent-embed src="attachment:<id>"> outside code blocks, then sweep all remaining <agent-embed>.
  if (afterEmbeds.toLowerCase().includes('<agent-embed')) {
    const ranges = plainMarkdownRanges(afterEmbeds)
    let out = ''
    let cursor = 0
    for (const range of ranges) {
      if (range.start > cursor) out += afterEmbeds.slice(cursor, range.start)
      const segment = afterEmbeds.slice(range.start, range.end)
      out += segment.replace(openAgentEmbedPattern, (_match, attrs: string) => {
        const srcMatch = srcAttrPattern.exec(attrs)
        const src = (srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? '').trim()
        const titleMatch = titleAttrPattern.exec(attrs)
        const title = (titleMatch?.[1] ?? titleMatch?.[2] ?? '').trim() || undefined
        return src ? resolveEmbed(src, title) : unavailableEmbedNotice
      })
      cursor = range.end
    }
    if (cursor < afterEmbeds.length) out += afterEmbeds.slice(cursor)
    afterEmbeds = replaceStreamingAgentEmbeds(out, unavailableEmbedNotice)
  }

  // 3. Resolve ![alt](attachment:<id>) and [label](attachment:<id>), and degrade unauthorized/external images.
  const ranges = plainMarkdownRanges(afterEmbeds)
  let rewritten = ''
  let cursor = 0
  for (const range of ranges) {
    if (range.start > cursor) rewritten += afterEmbeds.slice(cursor, range.start)
    const segment = afterEmbeds.slice(range.start, range.end)
    rewritten += segment.replace(
      markdownLinkPattern,
      (fullMatch, bangs: string, label: string, href: string, titlePart: string | undefined) => {
        const attachmentId = parseAttachmentRef(href)
        if (bangs.length > 0) {
          if (attachmentId) {
            const file = lookupAllowed(attachmentId)
            if (file && isInlineImageMediaType(file.mediaType)) {
              const item = appendAllowed(file)
              return `![${label}](${item.url})`
            }
            return label.trim() ? label : '图片'
          }
          const apiId = parseApiAttachmentId(href)
          if (apiId) {
            const existingItem = byId.get(apiId)
            if (existingItem && isInlineImageMediaType(existingItem.mediaType)) {
              return `![${label}](${existingItem.url})`
            }
            const file = lookupAllowed(apiId)
            if (file && isInlineImageMediaType(file.mediaType)) {
              const item = appendAllowed(file)
              return `![${label}](${item.url})`
            }
            return label.trim() ? label : '图片'
          }
          if (/^https?:\/\//iu.test(href)) return `[${label || '图片'}](${href})`
          return label.trim() ? label : '图片'
        }
        if (attachmentId) {
          const file = lookupAllowed(attachmentId)
          if (file) {
            const item = appendAllowed(file)
            return `[${label || item.name}](${item.url}${titlePart ?? ''})`
          }
          return label
        }
        return fullMatch
      },
    )
    cursor = range.end
  }
  if (cursor < afterEmbeds.length) rewritten += afterEmbeds.slice(cursor)

  return { text: rewritten, attachments }
}
