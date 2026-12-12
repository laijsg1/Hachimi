import { z } from 'zod'
import { idSchema, timestampMsSchema } from './entities.ts'

export const agentEmbedLinkTitle = 'agent-embed'
export const defaultStreamingEmbedPlaceholder = '正在准备交互组件…'

export const cardSourceSchema = z.strictObject({
  kind: z.literal('thread'),
  sessionId: idSchema,
  title: z.string().trim().min(1).max(160),
  repoName: z.string().max(160).nullable().optional(),
  branchLabel: z.string().max(160).nullable().optional(),
})

export const cardChoiceOptionSchema = z.strictObject({
  id: idSchema.max(64),
  label: z.string().trim().min(1).max(120),
  description: z.string().trim().max(240).optional(),
  recommended: z.boolean().optional(),
})

export const cardChoiceSchema = z.strictObject({
  mode: z.enum(['single', 'multi']),
  options: z.array(cardChoiceOptionSchema).min(2).max(8),
  allowOther: z.boolean().optional(),
  submitLabel: z.string().trim().min(1).max(40).optional(),
}).refine((choice) => new Set(choice.options.map((option) => option.id)).size === choice.options.length, {
  message: '选项 ID 必须唯一',
})

export const cardActionVariantSchema = z.enum(['primary', 'secondary', 'ghost'])

function isHttpUrl(value: string) {
  try {
    const parsed = new URL(value)
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname.length > 0
  } catch {
    return false
  }
}

export const cardActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    id: idSchema.max(64),
    kind: z.literal('reply'),
    label: z.string().trim().min(1).max(80),
    text: z.string().trim().min(1).max(1000),
    variant: cardActionVariantSchema.optional(),
  }),
  z.strictObject({
    id: idSchema.max(64),
    kind: z.literal('open_thread'),
    label: z.string().trim().min(1).max(80),
    threadSessionId: idSchema,
    variant: cardActionVariantSchema.optional(),
  }),
  z.strictObject({
    id: idSchema.max(64),
    kind: z.literal('open_url'),
    label: z.string().trim().min(1).max(80),
    url: z.string().trim().min(1).max(2048).refine(isHttpUrl, { message: '仅支持 http:// 或 https:// 链接' }),
    variant: cardActionVariantSchema.optional(),
  }),
])

export const cardFieldSchema = z.strictObject({
  label: z.string().trim().min(1).max(60),
  value: z.string().trim().min(1).max(240),
})

const messageCardBodyFields = {
  source: cardSourceSchema.optional(),
  title: z.string().trim().min(1).max(160).optional(),
  body: z.string().trim().max(1200).optional(),
  fields: z.array(cardFieldSchema).max(6).optional(),
  choice: cardChoiceSchema.optional(),
  actions: z.array(cardActionSchema).max(4).optional(),
}

function validateCardContent(card: {
  title?: string
  body?: string
  choice?: unknown
  actions?: readonly { id: string }[]
}) {
  return Boolean(card.title || card.body || card.choice || card.actions?.length)
}

function validateUniqueActionIds(card: { actions?: readonly { id: string }[] }) {
  return !card.actions || new Set(card.actions.map((action) => action.id)).size === card.actions.length
}

export const messageCardInputSchema = z.strictObject(messageCardBodyFields)
  .refine(validateCardContent, { message: '卡片至少需要包含标题、正文、选项或动作之一' })
  .refine(validateUniqueActionIds, { message: '动作 ID 必须唯一' })

export const messageCardSchema = z.strictObject({
  id: idSchema.max(64),
  ...messageCardBodyFields,
})
  .refine(validateCardContent, { message: '卡片至少需要包含标题、正文、选项或动作之一' })
  .refine(validateUniqueActionIds, { message: '动作 ID 必须唯一' })

export const cardStatusSchema = z.enum(['open', 'submitted', 'stale'])

export const cardResponsePayloadSchema = z.strictObject({
  optionIds: z.array(idSchema.max(64)).max(8).optional(),
  actionId: idSchema.max(64).optional(),
  otherText: z.string().trim().min(1).max(4000).optional(),
  summary: z.string().trim().min(1).max(500),
})

export const messageCardStateSchema = z.strictObject({
  cardId: idSchema.max(64),
  status: cardStatusSchema,
  revision: z.int().positive(),
  response: cardResponsePayloadSchema.nullable(),
  responseMessageId: idSchema.nullable(),
  updatedAtMs: timestampMsSchema,
})

export const cardRespondRequestSchema = z.strictObject({
  messageId: idSchema,
  cardId: idSchema.max(64),
  clientRequestId: idSchema.max(160),
  expectedRevision: z.int().positive(),
  optionIds: z.array(idSchema.max(64)).max(8).optional(),
  actionId: idSchema.max(64).optional(),
  otherText: z.string().trim().min(1).max(4000).optional(),
}).refine((req) => {
  const hasOptions = Boolean(req.optionIds && req.optionIds.length > 0)
  const hasAction = req.actionId !== undefined
  const hasOther = req.otherText !== undefined
  if (!hasOptions && !hasAction && !hasOther) return false
  if (hasAction && (hasOptions || hasOther)) return false
  return true
}, {
  message: '卡片响应必须提供有效选项、动作或补充文本',
}).refine((req) => !req.optionIds || new Set(req.optionIds).size === req.optionIds.length, {
  message: '选项 ID 不能重复',
})

export const messageCardsUpdatedFrameSchema = z.strictObject({
  version: z.literal(2),
  kind: z.literal('persistent'),
  type: z.literal('message.cards_updated'),
  sessionId: idSchema,
  messageId: idSchema,
  cardStates: z.array(messageCardStateSchema).min(1),
})

export type CardSource = z.infer<typeof cardSourceSchema>
export type CardChoiceOption = z.infer<typeof cardChoiceOptionSchema>
export type CardChoice = z.infer<typeof cardChoiceSchema>
export type CardActionVariant = z.infer<typeof cardActionVariantSchema>
export type CardAction = z.infer<typeof cardActionSchema>
export type CardField = z.infer<typeof cardFieldSchema>
export type MessageCardInput = z.infer<typeof messageCardInputSchema>
export type MessageCard = z.infer<typeof messageCardSchema>
export type CardStatus = z.infer<typeof cardStatusSchema>
export type CardResponsePayload = z.infer<typeof cardResponsePayloadSchema>
export type MessageCardState = z.infer<typeof messageCardStateSchema>
export type CardRespondRequest = z.infer<typeof cardRespondRequestSchema>
export type MessageCardsUpdatedFrame = z.infer<typeof messageCardsUpdatedFrameSchema>

export type AgentEmbedMatch = {
  raw: string
  src: string
  title?: string
  start: number
  end: number
}

const completeAgentEmbedPattern = /<agent-embed(?=\s|\/|>)([^>]*?)(?:\/>|>\s*<\/agent-embed>)/giu
const streamingAgentEmbedPattern = /<agent-embed(?=\s|\/|>|$)[^>]*?(?:\/>|>\s*<\/agent-embed>|>\s*<\/[^\n>]*$|>|$)/giu
const srcAttrPattern = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/iu
const titleAttrPattern = /\btitle\s*=\s*(?:"([^"]*)"|'([^']*)')/iu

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

export function extractAgentEmbeds(text: string): AgentEmbedMatch[] {
  if (!text.toLowerCase().includes('<agent-embed')) return []
  const matches: AgentEmbedMatch[] = []
  for (const range of plainMarkdownRanges(text)) {
    const segment = text.slice(range.start, range.end)
    completeAgentEmbedPattern.lastIndex = 0
    for (const found of segment.matchAll(completeAgentEmbedPattern)) {
      const attrs = found[1] ?? ''
      const srcMatch = srcAttrPattern.exec(attrs)
      const src = (srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? '').trim()
      if (!src) continue
      const titleMatch = titleAttrPattern.exec(attrs)
      const rawTitle = (titleMatch?.[1] ?? titleMatch?.[2] ?? '').trim()
      const start = range.start + (found.index ?? 0)
      matches.push({
        raw: found[0],
        src,
        ...(rawTitle ? { title: rawTitle } : {}),
        start,
        end: start + found[0].length,
      })
    }
  }
  return matches
}

export function replaceStreamingAgentEmbeds(
  text: string,
  placeholder = defaultStreamingEmbedPlaceholder,
): string {
  if (!text.toLowerCase().includes('<agent-embed')) return text
  const ranges = plainMarkdownRanges(text)
  if (ranges.length === 0) return text
  let out = ''
  let cursor = 0
  for (const range of ranges) {
    if (range.start > cursor) out += text.slice(cursor, range.start)
    const segment = text.slice(range.start, range.end)
    out += segment.replace(streamingAgentEmbedPattern, placeholder)
    cursor = range.end
  }
  if (cursor < text.length) out += text.slice(cursor)
  return out
}

function decodeBasicHtmlEntities(value: string) {
  return value
    .replace(/&amp;/giu, '&')
    .replace(/&lt;/giu, '<')
    .replace(/&gt;/giu, '>')
    .replace(/&quot;/giu, '"')
    .replace(/&#39;|&apos;/giu, "'")
}

function cleanEmbedTitle(value: string) {
  const cleaned = decodeBasicHtmlEntities(value)
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/[[\]]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  if (cleaned.length <= 120) return cleaned
  return cleaned.slice(0, 120).replace(/[\uD800-\uDBFF]$/u, '').trim()
}

export function extractEmbedTitle(rawTitle?: string | null, fallbackName?: string): string {
  if (typeof rawTitle === 'string') {
    const cleaned = cleanEmbedTitle(rawTitle)
    if (cleaned) return cleaned
  }
  if (typeof fallbackName === 'string') {
    const base = fallbackName.split(/[\\/]/u).at(-1) ?? fallbackName
    const withoutExt = base.replace(/\.html?$/iu, '')
    const cleaned = cleanEmbedTitle(withoutExt)
    if (cleaned) return cleaned
  }
  return '交互组件'
}

export function isAgentEmbedLink(title?: string | null): boolean {
  return typeof title === 'string' && title.trim() === agentEmbedLinkTitle
}

export function isHtmlMediaType(mediaType?: string | null): boolean {
  if (typeof mediaType !== 'string') return false
  return mediaType.split(';', 1)[0]?.trim().toLowerCase() === 'text/html'
}
